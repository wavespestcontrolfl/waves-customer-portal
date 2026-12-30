// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input } from '../ui';
import { etDatetimeLocalToISO, etDatetimeLocalValue, formatETDate } from '../../lib/timezone';

// How a promise ends, asked the same way on every screen (server/services/promise-endings.js):
//   const [end, endingDialog] = usePromiseEnding();
//   end(row, 'fulfill' | 'dismiss' | 'move', save)    // save(row, change); nothing is saved when they back out
// withPromiseEnding(Screen) hands a screen `end` and shows the pop-up for it.
// A customer's own promise, and one that already shows what kept it, need no answer.
const ASK = {
  fulfill: { title: 'How was it done?', choices: [['call', 'Call'], ['text', 'Text'], ['email', 'Email'], ['quote', 'Quote'], ['visit', 'Visit']] },
  dismiss: { title: 'Why is it not needed?', choices: [['customer_declined', 'Customer said no'], ['settled', 'Settled'], ['duplicate', 'Duplicate'], ['wrong_number', 'Wrong number']] },
};
const needsAnswer = (action, row) => row.party !== 'customer' && !(action === 'fulfill' && row.fulfillment?.strength === 'association' && !row.fulfillment.awaiting_visit);

// The record that may have kept an open promise, for a person to confirm. A booked visit is not one: the promise waits on it.
export const possiblyKept = (row) => (row.status === 'open' && row.fulfillment?.strength === 'association' && !row.fulfillment.awaiting_visit ? row.fulfillment : null);

// The visit a promise waits on: it is kept when that visit is done (server/services/promise-visit-done.js).
// visit_due_at is 11:59 PM on the visit's day.
export function VisitBooked({ row }) {
  if (row.status !== 'open' || !row.fulfillment?.awaiting_visit) return null;
  const day = row.fulfillment.visit_due_at && formatETDate(new Date(row.fulfillment.visit_due_at), { weekday: 'short', month: 'short', day: 'numeric' });
  return <div className="text-14 text-ink-secondary">{day ? `Visit booked for ${day}` : 'Visit on hold'}</div>;
}

// Money, damage or a complaint, for a login that may not clear it (server/services/promise-owner-only.js).
export const OwnerOnly = ({ row }) => (row.status === 'open' && row.owner_only ? <div className="text-14 text-ink-secondary">Only Adam can clear this</div> : null);

// How this promise may end. A reschedule link has no Move: its worker sends it, and skips one a person edited.
export function endingsFor(row, enabled = true) {
  if (!enabled) return [];
  if (row.owner_only) return ['move'];
  return row.party === 'customer' || row.kind === 'send_reschedule_link' ? ['fulfill', 'dismiss'] : ['fulfill', 'move', 'dismiss'];
}

function MoveForm({ due, onMove }) {
  const [at, setAt] = useState(() => (new Date(due).getTime() > Date.now() ? etDatetimeLocalValue(due) : ''));
  const [told, setTold] = useState(false);
  const submit = (event) => {
    event.preventDefault();
    event.stopPropagation();
    onMove({ action: 'move', due_at: etDatetimeLocalToISO(at), customer_told: told });
  };
  return (
    <form onSubmit={submit}>
      <DialogBody className="grid gap-3">
        <Field label="New date"><Input type="datetime-local" required value={at} onChange={(e) => setAt(e.target.value)} /></Field>
        <Checkbox id="promise-customer-told" label="Customer told" checked={told} onChange={(e) => setTold(e.target.checked)} />
      </DialogBody>
      <DialogFooter><Button type="submit" disabled={!at || !told}>Move</Button></DialogFooter>
    </form>
  );
}

export default function usePromiseEnding() {
  const [asked, setAsked] = useState(null);
  const askedRef = useRef(null);
  const settle = useCallback((answer) => {
    const open = askedRef.current;
    askedRef.current = null;
    setAsked(null);
    open?.resolve(answer);
  }, []);
  const ask = useCallback((action, row) => {
    settle(null);
    if (!needsAnswer(action, row)) return Promise.resolve({ action });
    return new Promise((resolve) => {
      askedRef.current = { action, row, resolve };
      setAsked(askedRef.current);
    });
  }, [settle]);
  useEffect(() => () => settle(null), [settle]);
  const backOut = () => settle(null);
  const dialog = asked && (
    <Dialog open size="sm" layer={1400} onClose={backOut}>
      <DialogHeader onClose={backOut}><DialogTitle>{ASK[asked.action]?.title || 'Move'}</DialogTitle></DialogHeader>
      {asked.action === 'move'
        ? <MoveForm due={asked.row.effective_due_at || asked.row.due_at} onMove={settle} />
        : <DialogBody className="grid gap-2">
          {ASK[asked.action].choices.map(([ending, label]) => <Button key={ending} onClick={() => settle({ action: asked.action, ending })}>{label}</Button>)}
        </DialogBody>}
    </Dialog>
  );
  const end = useCallback((row, action, save) => ask(action, row).then((change) => change && save(row, change)), [ask]);
  return [end, dialog];
}

export function withPromiseEnding(Screen) {
  return function PromiseEnding(props) {
    const [end, dialog] = usePromiseEnding();
    return <><Screen {...props} end={end} />{dialog}</>;
  };
}
