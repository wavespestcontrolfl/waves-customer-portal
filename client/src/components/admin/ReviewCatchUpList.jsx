// admin-ui-standard: v1
import { useCallback, useEffect, useState } from 'react';
import { ActionFeedback, Button, Card, Sheet, SheetBody, SheetHeader } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { ReviewTextCompose, useReviewTextOn, visitedLabel } from '../tech/ReviewTextPanel';

// Customers never asked for a review (owner 2026-12-21). One person at a time, on purpose: there is no way to pick
// several, and each text is read and sent by hand.
export default function ReviewCatchUpList() {
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(null);
  const canText = useReviewTextOn();

  const load = useCallback(() => {
    setError('');
    return adminFetch('/admin/reviews/catch-up').then(setList).catch((err) => setError(err?.message || 'The list did not load.'));
  }, []);
  useEffect(() => { load(); }, [load]);
  // A text that went out takes its customer off the list, so read it again after every close.
  const close = () => { setPicked(null); load(); };

  if (error) return <ActionFeedback error onRetry={load}>{error}</ActionFeedback>;
  if (!list) return <Card className="p-4 text-ui-body" role="status">Loading…</Card>;
  return (
    <div className="space-y-3">
      <Card className="p-4 space-y-1">
        <h2 className="m-0 text-18 font-semibold">Never asked for a review: {list.customers.length}{list.more && '+'}</h2>
        <p className="m-0 text-ui-body text-ink-secondary">
          Served in the last {list.days} days, with no review on record. Some may have reviewed already: Google does not tell us who posted.
        </p>
        {!canText && <p className="m-0 text-ui-body text-ink-secondary">Texting from this list is switched off.</p>}
      </Card>
      {list.customers.length > 0 && (
        <Card>
          <ul className="m-0 list-none divide-y divide-zinc-200 p-0">
            {list.customers.map((customer) => (
              <li key={customer.customerId} className="flex items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-ui-body font-semibold">{customer.name}</div>
                  <div className="text-14 text-ink-secondary">{[customer.city, customer.service, `visited ${visitedLabel(customer.visitedOn)}`].filter(Boolean).join(' · ')}</div>
                </div>
                {canText && <Button className="min-h-11 shrink-0" aria-label={`Text ${customer.name}`} onClick={() => setPicked(customer)}>Text</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Sheet open={Boolean(picked)} onClose={close} ariaLabel="Text review link">
        <SheetHeader><h2 className="m-0 text-18 font-semibold">Text review link</h2><Button variant="ghost" onClick={close}>Close</Button></SheetHeader>
        <SheetBody>{picked && <ReviewTextCompose customerId={picked.customerId} onDone={close} />}</SheetBody>
      </Sheet>
    </div>
  );
}
