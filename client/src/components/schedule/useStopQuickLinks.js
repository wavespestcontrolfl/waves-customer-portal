import { useCallback, useRef, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import { CUSTOMER_LINK_NOTES } from '../../lib/composerLinks';
import { dropEmailedReviewLink } from '../admin/customer360/CustomerSmsPanel';

const IDLE = { pending: null, error: '', notice: '' };
const emailedNotice = (d, removed) =>
  `Review request emailed${d.firstName ? ` to ${d.firstName}` : ''}.${removed ? ' The review link was removed from the saved text.' : ''}`;

// The ⋯ stop menu's Quick links (owner 2026-12-03): mints one customer link for the tapped visit and hands it to
// the message sheet, where nothing goes out until the person presses Send. One request at a time; reset (the menu
// closing) aborts it and drops a late answer. A link that comes back for another customer record is refused. A
// newer link of the same kind carries the one it replaces (address and line), so the sheet swaps it in place. A
// Review request names its channel: Text or Both goes into the draft like any link (Both emails when the person
// sends); Email sends the review email at once, so the menu reports it and the customer's Text or Both link comes
// out of the saved draft.
export default function useStopQuickLinks(onLink) {
  const inFlight = useRef(null);
  const minted = useRef(new Map());
  const [state, setState] = useState(IDLE);

  const reset = useCallback(() => {
    inFlight.current?.abort();
    inFlight.current = null;
    setState(IDLE);
  }, []);

  const mint = useCallback(async (target, serviceId, kind, channel) => {
    if (inFlight.current) return;
    const request = new AbortController();
    inFlight.current = request;
    setState({ ...IDLE, pending: kind });
    try {
      const d = await adminFetch('/admin/communications/customer-link', {
        method: 'POST',
        body: JSON.stringify({ phone: target.customer.phone, customerId: target.customer.id, kind, serviceId, channel }),
        signal: request.signal,
      });
      if (inFlight.current !== request) return;
      const key = `${target.customer.id}:${kind}`;
      if (channel === 'email' && d?.sent) {
        inFlight.current = null;
        minted.current.delete(key);
        setState({ ...IDLE, notice: emailedNotice(d, dropEmailedReviewLink(target.customer.id)) });
        return;
      }
      if (!d?.url) throw new Error('No link came back, so nothing was added.');
      if (d.customerId && String(d.customerId) !== target.customer.id) {
        throw new Error('That link is for a different customer record, so it was not added.');
      }
      inFlight.current = null;
      setState(IDLE);
      const line = String(d.line || '').trim() || d.url;
      const replace = minted.current.get(key) || null;
      minted.current.set(key, { url: d.url, line });
      onLink({
        ...target,
        link: { kind, url: d.url, line, firstName: d.firstName, replace, requestId: d.requestId, emailToo: channel === 'both', note: CUSTOMER_LINK_NOTES[kind](d) },
      });
    } catch (err) {
      if (inFlight.current !== request) return;
      inFlight.current = null;
      setState({ pending: null, error: err?.message || 'That link could not be made. Try again.' });
    }
  }, [onLink]);

  return { ...state, mint, reset };
}
